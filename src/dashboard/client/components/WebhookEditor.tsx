import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';

import { isDiscordWebhookUrl } from '../../../shared/discord.ts';
import { EVENT_NAMES } from '../../../shared/events.ts';
import { DEFAULT_WEBHOOK_FILTER, type WebhookEndpoint } from '../../../shared/types.ts';
import type { UpdateWebhookInput } from '../../schemas.ts';
import { api, ApiRequestError, errorMessage } from '../api.ts';
import { changedFields } from '../edits.ts';
import { BusyButton } from './BusyButton.tsx';
import { Dialog, DialogClose, type DialogHandle } from './Dialog.tsx';
import { LinkPicker, type PickedLink } from './LinkPicker.tsx';
import { clickSyntax, SearchBox, type SearchSyntax } from './SearchBox.tsx';
import { useCopy } from './Toast.tsx';

function filterSyntax(): SearchSyntax {
    const to = Date.now();
    const params = new URLSearchParams({ from: String(to - 30 * 86_400_000), to: String(to) });
    return { ...clickSyntax(params), label: 'Filter clicks', placeholder: 'e.g. region:ontario' };
}

function capitalize(text: string): string {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

export const KIND_LABELS = { standard: 'Signed JSON', discord: 'Discord' } as const;

export function commaList(text: string): string[] {
    return text
        .split(',')
        .map(t => t.trim())
        .filter(t => t !== '');
}

interface WebhookEditorProps {
    /** null to add a new endpoint. */
    endpoint: WebhookEndpoint | null;
    forLink?: PickedLink;
    onClose: () => void;
    onRefresh: () => void;
}

export function WebhookEditor({ endpoint, forLink, onClose, onRefresh }: WebhookEditorProps) {
    // A Discord URL comes back masked, so editing starts blank and keeps the old one.
    const [url, setUrl] = useState(endpoint?.kind === 'standard' ? endpoint.url : '');
    const [description, setDescription] = useState(endpoint?.description ?? '');
    const [clicks, setClicks] = useState(endpoint?.clicks ?? true);
    const [events, setEvents] = useState(
        (endpoint?.siteEvents ?? []).filter(n => Object.hasOwn(EVENT_NAMES, n))
    );
    const [customEvents, setCustomEvents] = useState(
        (endpoint?.siteEvents ?? []).filter(n => !Object.hasOwn(EVENT_NAMES, n)).join(', ')
    );
    const siteEvents = [...events, ...commaList(customEvents)];
    const [allLinks, setAllLinks] = useState(endpoint ? endpoint.allLinks : !forLink);
    const [links, setLinks] = useState<PickedLink[]>(endpoint?.links ?? (forLink ? [forLink] : []));
    const [tags, setTags] = useState(endpoint?.tags.join(', ') ?? '');
    const [includeIp, setIncludeIp] = useState(endpoint?.includeIp ?? false);
    const [filter, setFilter] = useState(
        endpoint ? (endpoint.filter ?? '') : DEFAULT_WEBHOOK_FILTER
    );
    const syntax = useMemo(() => filterSyntax(), []);
    const filterErrorId = useId();
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [saving, setSaving] = useState(false);
    const [secret, setSecret] = useState<string | null>(null);
    const dialog = useRef<DialogHandle>(null);

    // The dialog can be taller than the screen, with the field far above the save button.
    // The focus goes along, to the field or the error itself. Someone who moved on while it
    // was saving is left where they are.
    const form = useRef<HTMLFormElement>(null);
    const savedFrom = useRef<Element | null>(null);
    useEffect(() => {
        const alert = form.current?.querySelector('[role=alert]');
        if (!alert || document.activeElement !== savedFrom.current) return;
        const target = alert.closest('.field')?.querySelector('input') ?? alert;
        if (target instanceof HTMLElement) target.focus({ preventScroll: true });
        alert.scrollIntoView({ block: 'center' });
    }, [errors]);

    const kind = endpoint?.kind ?? (isDiscordWebhookUrl(url.trim()) ? 'discord' : 'standard');

    const save = async (event: FormEvent) => {
        event.preventDefault();
        if (saving) return;
        savedFrom.current = document.activeElement;
        setSaving(true);
        setErrors({});
        const fields = {
            description: description.trim() || null,
            clicks,
            siteEvents,
            allLinks,
            links: links.map(l => l.id),
            tags: commaList(tags.toLowerCase()),
            includeIp,
            filter: filter.trim() || null
        };
        try {
            if (endpoint) {
                const patch = changedFields<UpdateWebhookInput>(
                    {
                        ...endpoint,
                        description: endpoint.description || null,
                        links: endpoint.links.map(l => l.id)
                    },
                    { ...fields, ...(url.trim() && { url: url.trim() }) }
                );
                if (Object.keys(patch).length > 0) {
                    await api.updateWebhook(endpoint, patch);
                    onRefresh();
                }
                dialog.current?.close();
            } else {
                const created = await api.createWebhook({ url: url.trim(), ...fields });
                onRefresh();
                if (created.secret) setSecret(created.secret);
                else dialog.current?.close();
            }
        } catch (error) {
            // Only on failure: after a save the editor animates out, and flipping the
            // button back to its idle label would flicker during that.
            setSaving(false);
            if (error instanceof ApiRequestError) {
                if (error.status === 412) {
                    setErrors({ conflict: error.message });
                    onRefresh();
                    return;
                }
                const fieldErrors: Record<string, string> = {};
                for (const issue of error.issues ?? []) {
                    fieldErrors[issue.path.split('.')[0] || 'form'] = issue.message;
                }
                if (Object.keys(fieldErrors).length === 0) fieldErrors.form = error.message;
                setErrors(fieldErrors);
            } else {
                setErrors({ form: errorMessage(error) });
            }
        }
    };

    // A field's error shows under it while it's on screen, else at the end of the form.
    const onScreen = new Set(['url', 'filter', 'siteEvents', ...(allLinks ? [] : ['tags'])]);
    const offScreen = Object.entries(errors).find(([f]) => f !== 'form' && !onScreen.has(f));
    const formError = errors.form ?? (offScreen && `${capitalize(offScreen[0])}: ${offScreen[1]}`);

    if (secret) return <SecretDialog secret={secret} onClose={onClose} />;

    return (
        <Dialog
            ref={dialog}
            title={endpoint ? 'Edit webhook' : 'Add a webhook'}
            onClose={onClose}
            wide
        >
            <form ref={form} className="editor" onSubmit={e => void save(e)}>
                <label className="field">
                    <span>
                        URL{' '}
                        {(endpoint || url.trim()) && (
                            <span className="badge">{KIND_LABELS[kind]}</span>
                        )}
                    </span>
                    <input
                        type="url"
                        required={!endpoint}
                        value={url}
                        placeholder={
                            endpoint?.kind === 'discord'
                                ? `${endpoint.url} (leave blank to keep)`
                                : 'https://discord.com/api/webhooks/… or any https:// URL'
                        }
                        onChange={e => setUrl(e.target.value)}
                    />
                    {errors.url ? (
                        <small className="field-error" role="alert">
                            {errors.url}
                        </small>
                    ) : (
                        <small className="muted">
                            {kind === 'discord'
                                ? 'What you choose below arrives in the channel as embeds, batched to stay inside Discord’s rate limits.'
                                : 'Each click or event is POSTed as JSON, signed with Standard Webhooks. Paste a Discord webhook URL to post to a channel instead.'}
                        </small>
                    )}
                </label>
                <label className="field">
                    <span>Description</span>
                    <input
                        value={description}
                        placeholder="Optional, e.g. #clicks channel"
                        onChange={e => setDescription(e.target.value)}
                    />
                </label>
                <fieldset className="webhook-scope">
                    <legend>Send</legend>
                    <label className="checkbox">
                        <input
                            type="checkbox"
                            checked={clicks}
                            onChange={e => setClicks(e.target.checked)}
                        />
                        Clicks and page views
                    </label>
                    <div className="webhook-events">
                        <span className="muted">
                            And when a visitor on a tracked site does this:
                        </span>
                        <div className="webhook-event-names">
                            {Object.entries(EVENT_NAMES).map(([name, label]) => (
                                <label key={name} className="checkbox" title={name}>
                                    <input
                                        type="checkbox"
                                        checked={events.includes(name)}
                                        onChange={e =>
                                            setEvents(
                                                e.target.checked
                                                    ? [...events, name]
                                                    : events.filter(n => n !== name)
                                            )
                                        }
                                    />
                                    {label}
                                </label>
                            ))}
                        </div>
                        <label className="field">
                            <span>Your own events</span>
                            <input
                                value={customEvents}
                                placeholder="Optional, e.g. newsletter_signup, video_played"
                                autoCapitalize="none"
                                spellCheck={false}
                                onChange={e => setCustomEvents(e.target.value)}
                            />
                            {errors.siteEvents && (
                                <small className="field-error" role="alert">
                                    {errors.siteEvents}
                                </small>
                            )}
                        </label>
                        {siteEvents.length > 0 && (
                            <small className="muted">
                                Anyone can fake the events a page sends. Only{' '}
                                {EVENT_NAMES.checkout_completed} is safe to act on: it needs your
                                server’s key.
                            </small>
                        )}
                        {!clicks && siteEvents.length === 0 && (
                            <small className="warn">Choose at least one thing to send.</small>
                        )}
                    </div>
                </fieldset>
                <fieldset className="webhook-scope">
                    <legend>From</legend>
                    <label className="checkbox">
                        <input
                            type="radio"
                            name="scope"
                            checked={allLinks}
                            onChange={() => setAllLinks(true)}
                        />
                        Every link and site
                    </label>
                    <label className="checkbox">
                        <input
                            type="radio"
                            name="scope"
                            checked={!allLinks}
                            onChange={() => setAllLinks(false)}
                        />
                        Only the ones I choose
                    </label>
                    {!allLinks && (
                        <div className="webhook-scope-links">
                            <LinkPicker value={links} onChange={setLinks} />
                            <label className="field">
                                <span>And any link or site tagged</span>
                                <input
                                    value={tags}
                                    placeholder="Optional, e.g. promo, launch"
                                    onChange={e => setTags(e.target.value)}
                                />
                                {errors.tags && (
                                    <small className="field-error" role="alert">
                                        {errors.tags}
                                    </small>
                                )}
                            </label>
                            {links.length === 0 && !tags.trim() && (
                                <small className="warn">
                                    None chosen yet, so nothing will be sent. You can also turn them
                                    on from each link’s or site’s page.
                                </small>
                            )}
                        </div>
                    )}
                </fieldset>
                <div className="field">
                    <span>Only visitors matching</span>
                    <div>
                        <SearchBox
                            value={filter}
                            onChange={setFilter}
                            onCommit={setFilter}
                            syntax={syntax}
                            errorId={errors.filter ? filterErrorId : undefined}
                        />
                    </div>
                    {errors.filter ? (
                        <small className="field-error" role="alert" id={filterErrorId}>
                            {errors.filter}
                        </small>
                    ) : (
                        <small className="muted">
                            Uses the click history’s search. The default leaves out bots, datacenter
                            IPs, scrapers and abusive IPs; add e.g. <code>region:ontario</code> or{' '}
                            <code>-is:vpn</code>, or clear it to send everything. A site event is
                            checked by the page view it happened on. With a filter, each one waits
                            10 seconds so verdicts are in, and longer while one it reads is still to
                            come: up to 10 minutes for an IP lookup, 11 for a browser that doesn’t
                            report back.
                        </small>
                    )}
                </div>
                <label className="checkbox track-device">
                    <input
                        type="checkbox"
                        checked={includeIp}
                        onChange={e => setIncludeIp(e.target.checked)}
                    />
                    <span>
                        Include IP address, ISP and user agent
                        <small>
                            {kind === 'discord'
                                ? 'Everyone who can read the channel will see them.'
                                : 'Off by default: only coarse location, device and source leave the server.'}
                        </small>
                    </span>
                </label>
                {errors.conflict ? (
                    <p className="error" role="alert" tabIndex={-1}>
                        This webhook changed elsewhere. Your draft is still here.{' '}
                        <a href="/settings" target="_blank" rel="noreferrer">
                            Open the latest settings in a new tab
                        </a>{' '}
                        to compare and reapply your edits.
                    </p>
                ) : (
                    formError && (
                        <p className="error" role="alert" tabIndex={-1}>
                            {formError}
                        </p>
                    )
                )}
                <div className="button-row spread">
                    <span />
                    <span className="button-row">
                        <DialogClose className="button">Cancel</DialogClose>
                        <BusyButton type="submit" className="button primary" disabled={saving}>
                            {saving ? 'Saving…' : endpoint ? 'Save changes' : 'Add webhook'}
                        </BusyButton>
                    </span>
                </div>
            </form>
        </Dialog>
    );
}

export function SecretDialog({ secret, onClose }: { secret: string; onClose: () => void }) {
    const copy = useCopy();
    return (
        <Dialog title="Signing secret" onClose={onClose}>
            <p>
                Verify each request’s <code>webhook-signature</code> header with this secret. It
                won’t be shown again; rotate it to get a new one.
            </p>
            <pre className="code">{secret}</pre>
            <div className="button-row spread">
                <button
                    type="button"
                    className="button"
                    onClick={() => void copy(secret, 'Copied secret')}
                >
                    Copy secret
                </button>
                <DialogClose className="button primary">Done</DialogClose>
            </div>
        </Dialog>
    );
}
