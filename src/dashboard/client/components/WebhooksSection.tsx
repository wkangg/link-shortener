import { useRef, useState } from 'react';

import { eventName } from '../../../shared/events.ts';
import type { WebhookEndpoint } from '../../../shared/types.ts';
import { api, ApiRequestError } from '../api.ts';
import { formatCount, formatDateTime, formatRelative } from '../format.ts';
import { useApi } from '../useApi.ts';
import { useToast } from './Toast.tsx';
import { KIND_LABELS, SecretDialog, WebhookEditor } from './WebhookEditor.tsx';
import { WebhookLog } from './WebhookLog.tsx';

type Open =
    | { kind: 'editor'; endpoint: WebhookEndpoint | null }
    | { kind: 'log'; endpoint: WebhookEndpoint }
    | { kind: 'secret'; secret: string };

/** Settings → Webhooks: the endpoints, their health and their actions. */
export function WebhooksSection() {
    const toast = useToast();
    const [version, setVersion] = useState(0);
    const [open, setOpen] = useState<Open | null>(null);
    const endpoints = useApi(`webhooks:${version}`, () => api.webhooks(), 'webhooks');
    const reload = () => setVersion(v => v + 1);
    const addButton = useRef<HTMLButtonElement>(null);
    const heading = useRef<HTMLHeadingElement>(null);

    const act = async (run: () => Promise<unknown>, done: string) => {
        try {
            await run();
            toast.show(done);
            reload();
        } catch (error) {
            toast.show(error instanceof ApiRequestError ? error.message : String(error));
        }
    };

    return (
        <section>
            <h2 ref={heading} tabIndex={-1}>
                Webhooks
            </h2>
            <p>
                Send clicks, and what visitors do on your sites, somewhere else as they happen: a
                Discord channel, or any URL that accepts JSON (Zapier, n8n, your own server). Each
                endpoint has its own filters, and failed deliveries are retried for about a day.
            </p>

            {endpoints.error && (
                <p className="error">
                    Couldn’t load webhooks: {endpoints.error.message}{' '}
                    <button
                        type="button"
                        className="button small"
                        onClick={() => {
                            reload();
                            // Retry goes away while it loads.
                            heading.current?.focus();
                        }}
                    >
                        Retry
                    </button>
                </p>
            )}
            {endpoints.data && endpoints.data.length > 0 && (
                <ul className="webhook-list">
                    {endpoints.data.map(endpoint => (
                        <WebhookRow
                            key={endpoint.id}
                            endpoint={endpoint}
                            onEdit={() => setOpen({ kind: 'editor', endpoint })}
                            onLog={() => setOpen({ kind: 'log', endpoint })}
                            onToggle={enabled =>
                                void act(
                                    () => api.updateWebhook(endpoint.id, { enabled }),
                                    enabled ? 'Webhook on' : 'Webhook off'
                                )
                            }
                            onTest={() =>
                                void act(
                                    () => api.testWebhook(endpoint.id),
                                    'Test event queued; check the delivery log'
                                ).then(() => {
                                    // It goes out within a second or two; show how it went.
                                    setTimeout(reload, 2500);
                                })
                            }
                            onRotate={() =>
                                void (async () => {
                                    try {
                                        const { secret } = await api.rotateWebhookSecret(
                                            endpoint.id
                                        );
                                        setOpen({ kind: 'secret', secret });
                                    } catch (error) {
                                        toast.show(String(error));
                                    }
                                })()
                            }
                            onDelete={row =>
                                void act(async () => {
                                    await api.deleteWebhook(endpoint.id);
                                    // The row is about to go. If the focus is still in it, that
                                    // moves on to the row that takes its place, which needs no scrolling.
                                    if (!row?.contains(document.activeElement)) return;
                                    const next =
                                        row.nextElementSibling ?? row.previousElementSibling;
                                    (next instanceof HTMLElement ? next : addButton.current)?.focus(
                                        { preventScroll: row.nextElementSibling !== null }
                                    );
                                }, 'Webhook deleted')
                            }
                        />
                    ))}
                </ul>
            )}
            <button
                ref={addButton}
                type="button"
                className="button small"
                onClick={() => setOpen({ kind: 'editor', endpoint: null })}
            >
                Add webhook
            </button>

            {open?.kind === 'editor' && (
                <WebhookEditor
                    endpoint={open.endpoint}
                    onClose={() => {
                        setOpen(null);
                        // After showing the secret, which replaced the dialog this opened. Not
                        // after an edit: Safari has the focus on the page then, far from here.
                        if (!open.endpoint && document.activeElement === document.body)
                            addButton.current?.focus();
                    }}
                    onSaved={reload}
                />
            )}
            {open?.kind === 'log' && (
                <WebhookLog
                    endpoint={open.endpoint}
                    onClose={() => {
                        setOpen(null);
                        reload();
                    }}
                />
            )}
            {open?.kind === 'secret' && (
                <SecretDialog secret={open.secret} onClose={() => setOpen(null)} />
            )}
        </section>
    );
}

interface WebhookRowProps {
    endpoint: WebhookEndpoint;
    onEdit: () => void;
    onLog: () => void;
    onToggle: (enabled: boolean) => void;
    onTest: () => void;
    onRotate: () => void;
    onDelete: (row: HTMLElement | null) => void;
}

/** "Clicks", "Clicks, Started checkout and 2 more events". */
export function sendsSummary(endpoint: WebhookEndpoint): string {
    const names = endpoint.siteEvents.map(name => eventName(name));
    const more = names.length - 3;
    return [
        ...(endpoint.clicks ? ['Clicks'] : []),
        ...(more > 1 ? [...names.slice(0, 3), `${more} more events`] : names)
    ].join(', ');
}

/** "All links and sites", "Only /a, /b and links tagged promo", "No links chosen yet". */
function scopeSummary(endpoint: WebhookEndpoint): string {
    if (endpoint.allLinks) return 'All links and sites';
    const shown = endpoint.links.slice(0, 5).map(l => `/${l.slug}`);
    const more = endpoint.links.length - shown.length;
    const parts = [
        shown.length > 0 ? shown.join(', ') + (more > 0 ? ` and ${more} more` : '') : null,
        endpoint.tags.length > 0 ? `links tagged ${endpoint.tags.join(', ')}` : null
    ].filter(Boolean);
    return parts.length > 0 ? `Only ${parts.join(' and ')}` : 'No links chosen yet';
}

function health(endpoint: WebhookEndpoint): { text: string; tone: 'ok' | 'warn' | 'muted' } {
    if (!endpoint.enabled) {
        return endpoint.disabledReason
            ? { text: `Turned off: ${endpoint.disabledReason}`, tone: 'warn' }
            : { text: 'Off', tone: 'muted' };
    }
    if (endpoint.failingSince !== null) {
        const error = endpoint.lastEvent?.error;
        return {
            text: `Failing since ${formatRelative(endpoint.failingSince)}${error ? `: ${error}` : ''}`,
            tone: 'warn'
        };
    }
    const last = endpoint.lastEvent;
    if (!last) return { text: 'Nothing sent yet', tone: 'muted' };
    return last.status === 'delivered'
        ? { text: `Last delivered ${formatRelative(last.at)}`, tone: 'ok' }
        : {
              text: `Last failed ${formatRelative(last.at)}: ${last.error ?? 'error'}`,
              tone: 'warn'
          };
}

function WebhookRow(props: WebhookRowProps) {
    const { endpoint } = props;
    const row = useRef<HTMLLIElement>(null);
    const [confirm, setConfirm] = useState<'delete' | 'rotate' | null>(null);
    // The question last asked, whose button takes the focus back when it's answered.
    const [asked, setAsked] = useState<'delete' | 'rotate' | null>(null);
    const ask = (question: 'delete' | 'rotate') => {
        setConfirm(question);
        setAsked(question);
    };
    const status = health(endpoint);
    const { pending, delivered, skipped, failed } = endpoint.counts;
    const filters = [
        scopeSummary(endpoint),
        endpoint.filter ? `matching ${endpoint.filter}` : 'every visitor',
        endpoint.includeIp ? 'with IP addresses' : null
    ].filter(Boolean);

    return (
        <li className="webhook" ref={row} tabIndex={-1}>
            <div className="webhook-head">
                <div className="webhook-title">
                    <strong>{endpoint.description ?? KIND_LABELS[endpoint.kind]}</strong>
                    <span className="badge">{KIND_LABELS[endpoint.kind]}</span>
                </div>
                <label className="checkbox">
                    <input
                        type="checkbox"
                        checked={endpoint.enabled}
                        onChange={e => props.onToggle(e.target.checked)}
                    />
                    On
                </label>
            </div>
            <code className="webhook-url">{endpoint.url}</code>
            <p className={`webhook-health ${status.tone}`}>{status.text}</p>
            <p className="muted webhook-meta">
                Sends {sendsSummary(endpoint)}. {filters.join(', ')}. In the last 7 days:{' '}
                {formatCount(delivered)} delivered, {formatCount(skipped)} skipped,{' '}
                {formatCount(failed)} failed
                {pending > 0 && `, ${formatCount(pending)} queued`}. Added{' '}
                <span title={formatDateTime(endpoint.createdAt)}>
                    {formatRelative(endpoint.createdAt)}
                </span>
                .
            </p>
            {confirm ? (
                <span className="confirm">
                    {confirm === 'delete'
                        ? 'Delete this webhook and its delivery log?'
                        : 'Make a new secret? The current one stops working right away.'}
                    <button
                        type="button"
                        className={confirm === 'delete' ? 'button small danger' : 'button small'}
                        onClick={() => {
                            setConfirm(null);
                            if (confirm === 'delete') props.onDelete(row.current);
                            else props.onRotate();
                        }}
                    >
                        {confirm === 'delete' ? 'Delete' : 'Rotate secret'}
                    </button>
                    <button
                        type="button"
                        className="button small"
                        autoFocus
                        onClick={() => setConfirm(null)}
                    >
                        Cancel
                    </button>
                </span>
            ) : (
                <div className="button-row">
                    <button
                        type="button"
                        className="button small"
                        disabled={!endpoint.enabled}
                        onClick={props.onTest}
                    >
                        Send test
                    </button>
                    <button type="button" className="button small" onClick={props.onLog}>
                        Delivery log
                    </button>
                    <button type="button" className="button small" onClick={props.onEdit}>
                        Edit
                    </button>
                    {endpoint.kind === 'standard' && (
                        <button
                            type="button"
                            className="text-button"
                            autoFocus={asked === 'rotate'}
                            onClick={() => ask('rotate')}
                        >
                            Rotate secret
                        </button>
                    )}
                    <button
                        type="button"
                        className="text-button danger"
                        autoFocus={asked === 'delete'}
                        onClick={() => ask('delete')}
                    >
                        Delete
                    </button>
                </div>
            )}
        </li>
    );
}
