import { formatMoney } from '../../../shared/events.ts';
import type { CampaignRow } from '../../../shared/types.ts';
import { formatCount } from '../format.ts';

const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumSignificantDigits: 3 });

function Revenue({ orders, revenue }: CampaignRow) {
    if (orders === 0) return <>—</>;
    let missing = orders;
    for (const sale of revenue) missing -= sale.orders;
    return (
        <>
            {revenue.map(({ currency, amount }) => (
                <div key={currency}>{formatMoney(amount, currency, undefined, 'code')}</div>
            ))}
            {missing > 0 && <div className="muted">{formatCount(missing)} unpriced</div>}
        </>
    );
}

function Campaign({ row }: { row: CampaignRow }) {
    const { source, campaign, sessions, buyers, conversionRate, orders } = row;
    return (
        <tr>
            <th scope="row">
                {source === null ? (
                    'No session recorded'
                ) : (
                    <>
                        <bdi>{campaign ?? 'No campaign'}</bdi>
                        <div className="muted">
                            <bdi>
                                {source === 'Direct' || !source.trim()
                                    ? 'Direct / unknown'
                                    : source}
                            </bdi>
                        </div>
                    </>
                )}
            </th>
            <td>{source === null ? '—' : formatCount(sessions)}</td>
            <td>{source === null ? '—' : formatCount(buyers)}</td>
            <td>
                {conversionRate === null ? (
                    '—'
                ) : (
                    <div className="campaign-rate">
                        <span className="top-bar" style={{ width: `${conversionRate * 100}%` }} />
                        <span className="top-count">{percent.format(conversionRate)}</span>
                    </div>
                )}
            </td>
            <td>{formatCount(orders)}</td>
            <td>
                <Revenue {...row} />
            </td>
        </tr>
    );
}

export function Campaigns({ rows, sessions }: { rows: CampaignRow[]; sessions: number }) {
    let shown = 0;
    for (const row of rows) shown += row.sessions;
    return (
        <section className="panel campaigns" aria-label="Campaign conversions">
            <header className="panel-header">
                <h3>Campaign conversions</h3>
                {shown < sessions && (
                    <span className="history-hint">
                        Top 10 by sessions · {shown.toLocaleString()} of {sessions.toLocaleString()}{' '}
                        sessions
                    </span>
                )}
            </header>
            {rows.length === 0 ? (
                <p className="panel-empty">No sessions or orders match these filters.</p>
            ) : (
                <>
                    <p className="history-hint">
                        Filters select sessions by any matching page. Orders go to the first
                        recorded page, even when checkout happens later. Each session that buys
                        counts as one buyer.
                    </p>
                    <div
                        className="history-scroll"
                        tabIndex={0}
                        role="region"
                        aria-label="Campaign results"
                    >
                        <table
                            className="history-table"
                            aria-label="Conversions by landing campaign and source"
                        >
                            <thead>
                                <tr>
                                    <th scope="col">Campaign / source</th>
                                    <th scope="col">Sessions</th>
                                    <th scope="col">Buyers</th>
                                    <th scope="col">Conversion</th>
                                    <th scope="col">Orders</th>
                                    <th scope="col">Revenue</th>
                                </tr>
                            </thead>
                            <tbody>
                                {rows.map(row => (
                                    <Campaign
                                        key={JSON.stringify([row.source, row.campaign])}
                                        row={row}
                                    />
                                ))}
                            </tbody>
                        </table>
                    </div>
                </>
            )}
        </section>
    );
}
