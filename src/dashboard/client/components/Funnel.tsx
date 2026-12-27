import { useState } from 'react';

import { eventName, MAX_FUNNEL_STEPS } from '../../../shared/events.ts';
import type { FunnelResponse } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { formatCount } from '../format.ts';
import { useApi } from '../useApi.ts';

const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });

/** "12.5%"; a dash when there was nobody to convert. */
const share = (count: number, of: number) => (of === 0 ? '–' : percent.format(count / of));

interface FunnelTableProps {
    /** Undefined when it couldn't be loaded: the steps can still be changed. */
    data: FunnelResponse | undefined;
    /** Event names to choose from. */
    names: string[];
    /** The steps picked, which `data` may still be loading for. */
    steps: string[];
    /** The numbers are for earlier filters or steps. */
    stale?: boolean;
    onChange: (steps: string[]) => void;
}

export function FunnelTable({
    data,
    names: known,
    steps,
    stale = false,
    onChange
}: FunnelTableProps) {
    const counts = data?.steps ?? [];
    const missing = data ? '…' : '–';
    // A step's count depends only on the steps up to it, so those before a change stay right.
    const changed = steps.findIndex((name, i) => counts[i]?.name !== name);
    const reached = counts.slice(0, changed === -1 ? steps.length : changed);
    // Names picked before a filter that leaves them out are still picked.
    const names = [...new Set([...known, ...steps])];
    const options = names.map(name => (
        <option key={name} value={name}>
            {eventName(name)}
        </option>
    ));

    return (
        <>
            {steps.length > 0 && (
                <div
                    className="history-scroll"
                    tabIndex={0}
                    role="region"
                    aria-label="Funnel steps"
                >
                    <table className="history-table" data-stale={stale}>
                        <thead>
                            <tr>
                                <th scope="col">Step</th>
                                <th scope="col">Sessions</th>
                                <th scope="col">Of all sessions</th>
                                <th scope="col">From previous</th>
                                <th scope="col">Dropped off</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr>
                                <th scope="row">All sessions</th>
                                <td>{data ? formatCount(data.sessions) : missing}</td>
                                <td />
                                <td />
                                <td />
                            </tr>
                            {steps.map((name, i) => {
                                const count = reached[i]?.sessions;
                                const before = i === 0 ? data?.sessions : reached[i - 1]?.sessions;
                                const loaded = data && count !== undefined && before !== undefined;
                                return (
                                    // eslint-disable-next-line react/no-array-index-key -- a step is its position; names repeat
                                    <tr key={i}>
                                        <th scope="row">
                                            <div className="funnel-step">
                                                {i + 1}
                                                <select
                                                    aria-label={`Step ${i + 1}`}
                                                    value={name}
                                                    onChange={e =>
                                                        onChange(steps.with(i, e.target.value))
                                                    }
                                                >
                                                    {options}
                                                </select>
                                                <button
                                                    type="button"
                                                    className="icon-button"
                                                    aria-label={`Remove step ${i + 1}`}
                                                    onClick={() => onChange(steps.toSpliced(i, 1))}
                                                >
                                                    ×
                                                </button>
                                            </div>
                                        </th>
                                        <td>{loaded ? formatCount(count) : missing}</td>
                                        <td>
                                            {loaded && (
                                                <div className="funnel-share">
                                                    <span
                                                        className="top-bar"
                                                        style={{
                                                            width: `${data.sessions === 0 ? 0 : (count / data.sessions) * 100}%`
                                                        }}
                                                    />
                                                    <span className="top-count">
                                                        {share(count, data.sessions)}
                                                    </span>
                                                </div>
                                            )}
                                        </td>
                                        <td>{loaded && share(count, before)}</td>
                                        <td>
                                            {loaded &&
                                                `${formatCount(before - count)} (${share(before - count, before)})`}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
            {names.length === 0 ? (
                <p className="panel-empty">No events yet</p>
            ) : (
                steps.length < MAX_FUNNEL_STEPS && (
                    <select
                        className="funnel-add"
                        aria-label="Add a step"
                        value=""
                        onChange={e => onChange([...steps, e.target.value])}
                    >
                        <option value="" disabled>
                            {steps.length === 0 ? 'Choose the first event…' : 'Add the next event…'}
                        </option>
                        {options}
                    </select>
                )
            )}
        </>
    );
}

interface FunnelProps {
    /** Stats query params without the steps. */
    params: URLSearchParams;
    refreshKey: string;
    /** useApi `keep` name while the filters are at their defaults. */
    keep?: string;
}

/** How many sessions did a sequence of events the user picks, and where the rest stopped. */
export function Funnel({ params, refreshKey, keep }: FunnelProps) {
    const [steps, setSteps] = useState<string[]>([]);
    const query = new URLSearchParams(params);
    for (const name of steps) query.append('step', name);
    const { data, error, loading } = useApi(
        `${refreshKey}|${query}`,
        signal => api.funnel(query, signal),
        // The steps reset with the page, so only the list of events is worth keeping.
        steps.length === 0 ? keep : undefined
    );
    // An error replaces the data, but the steps can still be changed with the names it had.
    const [names, setNames] = useState(data?.names);
    if (data && data.names !== names) setNames(data.names);
    return (
        <section className="panel funnel" aria-label="Funnel">
            <header className="panel-header">
                <h3>Funnel</h3>
                <span className="history-hint">
                    Sessions that did these events in this order, with anything in between
                </span>
            </header>
            {error && <p className="panel-empty">Couldn’t load: {error.message}</p>}
            {names ? (
                <FunnelTable
                    data={data}
                    names={names}
                    steps={steps}
                    stale={loading}
                    onChange={setSteps}
                />
            ) : (
                !error && <p className="panel-empty">Loading…</p>
            )}
        </section>
    );
}
