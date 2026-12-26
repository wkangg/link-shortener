import { Fragment, type ReactNode } from 'react';

import type { BehaviorResponse, CheckoutFunnel, EventRow } from '../../../shared/types.ts';
import { formatCount, formatMoney, formatSeconds, hostOf } from '../format.ts';
import { exactTerm } from './SearchBox.tsx';

/** What the page's search does with a term, and whether it's already in it. */
export interface TermSearch {
    toggle: (term: string, reverse: boolean) => void;
    has: (term: string) => boolean;
}

interface Row {
    key: string;
    label: string;
    title?: string;
    /** Bar length, 0-1. */
    share: number;
    value: string;
    /** The search term a click toggles; the row isn't a button without one. */
    term?: string;
}

function Panel({
    title,
    rows,
    empty,
    search,
    children
}: {
    title: string;
    rows: Row[];
    empty: string;
    search: TermSearch;
    children?: ReactNode;
}) {
    return (
        <section className="panel" aria-label={title}>
            <header className="panel-header">
                <h3>{title}</h3>
            </header>
            {rows.length === 0 && <p className="panel-empty">{empty}</p>}
            <ol className="top-rows">
                {rows.map(({ key, label, title: hint, share, value, term }) => {
                    const content = (
                        <>
                            <span className="top-bar" style={{ width: `${share * 100}%` }} />
                            <span className="top-label">{label}</span>
                            <span className="top-count">{value}</span>
                        </>
                    );
                    return (
                        <li key={key}>
                            {term === undefined ? (
                                <div className="top-row static" title={hint}>
                                    {content}
                                </div>
                            ) : (
                                <button
                                    type="button"
                                    className="top-row"
                                    title={hint}
                                    aria-pressed={search.has(term)}
                                    onClick={e => search.toggle(term, e.shiftKey)}
                                >
                                    {content}
                                </button>
                            )}
                        </li>
                    );
                })}
            </ol>
            {children}
        </section>
    );
}

/** How the events the dashboard knows read; others show their name with spaces. */
const EVENT_NAMES: Record<string, string> = {
    link_click: 'Link pressed',
    button_click: 'Button pressed',
    search_submitted: 'Searched',
    product_added_to_cart: 'Added to cart',
    product_removed_from_cart: 'Removed from cart',
    checkout_started: 'Started checkout',
    checkout_completed: 'Completed checkout'
};

function eventName(name: string): string {
    const words = name.replaceAll('_', ' ');
    // A site can name an event `constructor`.
    const known = Object.hasOwn(EVENT_NAMES, name) ? EVENT_NAMES[name] : undefined;
    return known ?? words.charAt(0).toUpperCase() + words.slice(1);
}

function eventRows(rows: EventRow[], label: (row: EventRow) => string, filter = false): Row[] {
    const max = Math.max(1, ...rows.map(r => r.count));
    return rows.map(row => ({
        key: JSON.stringify([row.value, row.url]),
        label: label(row),
        title: `${row.url ? `${row.url}\n` : ''}${formatCount(row.count)} times in ${formatCount(row.sessions)} sessions`,
        share: row.count / max,
        value: formatCount(row.count),
        ...(filter && row.value !== null && { term: exactTerm('event', row.value) })
    }));
}

function funnelRows(funnel: CheckoutFunnel): Row[] {
    const step = (label: string, count: number, term?: string): Row => {
        // A completed order whose page never reported a session can outnumber the sessions.
        const share = funnel.sessions === 0 ? 0 : Math.min(1, count / funnel.sessions);
        return {
            key: label,
            label,
            share,
            value: `${formatCount(count)} · ${(share * 100).toFixed(share > 0 && share < 0.1 ? 1 : 0)}%`,
            ...(term !== undefined && { term })
        };
    };
    return [
        step('Sessions', funnel.sessions),
        step('Added to cart', funnel.addedToCart, exactTerm('event', 'product_added_to_cart')),
        // Either checkout event: a purchase counts even if its start wasn't reported.
        step(
            'Reached checkout',
            funnel.reachedCheckout,
            '(event:=checkout_started || event:=checkout_completed)'
        ),
        step('Completed checkout', funnel.completed, exactTerm('event', 'checkout_completed'))
    ];
}

function Checkout({ funnel }: { funnel: CheckoutFunnel }) {
    const { abandoned, inProgress, completed, revenue } = funnel;
    const ended = abandoned + completed;
    return (
        <dl className="funnel-facts">
            <div title="Started checkout over an hour ago without buying">
                <dt>Abandoned checkouts</dt>
                <dd>
                    {formatCount(abandoned)}
                    {ended > 0 && ` (${Math.round((abandoned / ended) * 100)}%)`}
                </dd>
            </div>
            {inProgress > 0 && (
                <div>
                    <dt>In checkout now</dt>
                    <dd>{formatCount(inProgress)}</dd>
                </div>
            )}
            {revenue.map(({ currency, amount, orders }) => (
                <Fragment key={currency}>
                    <div>
                        <dt>Sales</dt>
                        <dd>
                            {formatMoney(amount, currency)} from {formatCount(orders)}{' '}
                            {orders === 1 ? 'order' : 'orders'}
                        </dd>
                    </div>
                    <div>
                        <dt>Average order</dt>
                        <dd>{formatMoney(amount / orders, currency)}</dd>
                    </div>
                </Fragment>
            ))}
        </dl>
    );
}

/** What visitors did on a site: the checkout funnel, time on pages and events. */
export function BehaviorPanels({ data, search }: { data: BehaviorResponse; search: TermSearch }) {
    const slowest = Math.max(1, ...data.pages.map(p => p.avgEngagedMs));
    return (
        <div className="panels behavior">
            {data.funnel && (
                <Panel
                    title="Checkout"
                    rows={funnelRows(data.funnel)}
                    empty="Nothing yet"
                    search={search}
                >
                    <Checkout funnel={data.funnel} />
                </Panel>
            )}
            <Panel
                title="Links pressed"
                rows={eventRows(data.links, r => r.value ?? hostOf(r.url ?? '(no text)'))}
                empty="No links pressed yet"
                search={search}
            />
            {data.buttons.length > 0 && (
                <Panel
                    title="Buttons pressed"
                    rows={eventRows(data.buttons, r => r.value ?? '(no text)')}
                    empty=""
                    search={search}
                />
            )}
            <Panel
                title="Time on page"
                rows={data.pages.map(p => ({
                    key: p.page,
                    label: p.page,
                    title: `Average of ${formatCount(p.views)} views`,
                    share: p.avgEngagedMs / slowest,
                    value: formatSeconds(p.avgEngagedMs / 1000),
                    term: exactTerm('page', p.page)
                }))}
                empty="Nothing yet"
                search={search}
            />
            {data.cart.length > 0 && (
                <Panel
                    title="Added to cart"
                    rows={eventRows(data.cart, r => r.value ?? '(no name)')}
                    empty=""
                    search={search}
                />
            )}
            {data.searches.length > 0 && (
                <Panel
                    title="Searches"
                    rows={eventRows(data.searches, r => r.value ?? '(empty)')}
                    empty=""
                    search={search}
                />
            )}
            <Panel
                title="Events"
                rows={eventRows(data.events, r => eventName(r.value ?? ''), true)}
                empty="No events yet"
                search={search}
            />
        </div>
    );
}
