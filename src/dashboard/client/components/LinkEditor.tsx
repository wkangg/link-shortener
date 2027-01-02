import { type FormEvent, useRef, useState } from 'react';

import type { Link, RedirectType, TrackMode } from '../../../shared/types.ts';
import type { UpdateLinkInput } from '../../schemas.ts';
import { api, ApiRequestError, errorMessage } from '../api.ts';
import { changedFields } from '../edits.ts';
import { hostOf } from '../format.ts';
import { BusyButton } from './BusyButton.tsx';
import { Dialog, DialogClose, type DialogHandle } from './Dialog.tsx';
import { commaList } from './WebhookEditor.tsx';

const UTM_FIELDS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;

interface LinkEditorProps {
    link: Link;
    shortOrigin: string;
    onClose: () => void;
    onSavingChange: (saving: boolean) => void;
    onConflict: () => Promise<void>;
    onSaved: (link: Link) => void;
    onDeleted: (link: Link) => void;
}

function toLocalInput(ms: number | null): string {
    if (ms === null) return '';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const year = String(d.getFullYear()).padStart(4, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hour = String(d.getHours()).padStart(2, '0');
    const minute = String(d.getMinutes()).padStart(2, '0');
    return `${year}-${month}-${day}T${hour}:${minute}`;
}

function parseUrl(url: string): URL | null {
    try {
        return new URL(url);
    } catch {
        return null;
    }
}

function utmOf(url: string): Record<string, string> {
    const params = parseUrl(url)?.searchParams;
    return Object.fromEntries(UTM_FIELDS.map(k => [k, params?.get(k) ?? '']));
}

function withUtm(url: string, key: string, value: string): string {
    const destination = parseUrl(url);
    if (!destination) return url;
    if (value) destination.searchParams.set(key, value);
    else destination.searchParams.delete(key);
    return destination.href;
}

export function LinkEditor({
    link: initialLink,
    shortOrigin,
    onClose,
    onSavingChange,
    onConflict,
    onSaved,
    onDeleted
}: LinkEditorProps) {
    // A list refresh must not advance the revision underneath an open draft.
    // eslint-disable-next-line react/hook-use-state -- the opening snapshot
    const [link] = useState(initialLink);
    const [url, setUrl] = useState(link.url);
    // The root link has an empty slug; it's typed as `/`.
    const [slug, setSlug] = useState(link.slug || '/');
    const [title, setTitle] = useState(link.title ?? '');
    const [tags, setTags] = useState(link.tags.join(', '));
    const [redirectType, setRedirectType] = useState<RedirectType>(link.redirectType);
    const [expires, setExpires] = useState(toLocalInput(link.expiresAt));
    const [trackDevice, setTrackDevice] = useState(link.trackDevice);
    const [trackMode, setTrackMode] = useState<TrackMode>(link.trackMode);
    const [blankPage, setBlankPage] = useState(link.blankPage);
    const [utm, setUtm] = useState(() => utmOf(link.url));
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [saving, setSaving] = useState(false);
    // null until first asked, so "Delete link" only takes focus when coming back from "Keep".
    const [confirmDelete, setConfirmDelete] = useState<boolean | null>(null);
    const dialog = useRef<DialogHandle>(null);
    // A pixel has no redirect: a label instead of a destination, and no UTM tags,
    // redirect type or tracking page.
    const site = link.kind === 'pixel';

    const save = async (event: FormEvent) => {
        event.preventDefault();
        if (saving) return;
        const yearEnd = expires.indexOf('-');
        const dateTime =
            yearEnd > 4
                ? `+${expires.slice(0, yearEnd).padStart(6, '0')}${expires.slice(yearEnd)}`
                : expires;
        const expiresAt = dateTime ? new Date(dateTime).getTime() : null;
        const expiresEdited = expires !== toLocalInput(link.expiresAt);
        if (expiresEdited && Number.isNaN(expiresAt)) {
            setErrors({ expiresAt: 'Enter a valid expiration date' });
            return;
        }
        setSaving(true);
        onSavingChange(true);
        setErrors({});
        try {
            const patch = changedFields<UpdateLinkInput>(
                { ...link, slug: link.slug || '/', title: link.title || null },
                {
                    slug: slug.trim(),
                    title: title.trim() || null,
                    tags: commaList(tags.toLowerCase()),
                    ...(expiresEdited && { expiresAt }),
                    ...(!site && {
                        url: url.trim(),
                        redirectType,
                        trackDevice,
                        trackMode,
                        blankPage
                    })
                }
            );
            if (Object.keys(patch).length === 0) {
                dialog.current?.close();
                return;
            }
            const saved = await api.updateLink(link, patch);
            onSaved(saved);
            dialog.current?.close();
        } catch (error) {
            // Only on failure: after a save the editor animates out, and flipping the
            // button back to its idle label would flicker during that.
            setSaving(false);
            if (error instanceof ApiRequestError) {
                if (error.status === 412) {
                    setErrors({ conflict: error.message });
                    await onConflict();
                    return;
                }
                const fieldErrors: Record<string, string> = { form: error.message };
                for (const issue of error.issues ?? []) {
                    // The path of a refused tag is e.g. `tags.0`.
                    fieldErrors[issue.path.split('.')[0] || 'form'] = issue.message;
                }
                setErrors(fieldErrors);
            } else {
                setErrors({ form: errorMessage(error) });
            }
        } finally {
            onSavingChange(false);
        }
    };

    const remove = async () => {
        setErrors({});
        try {
            await api.deleteLink(link.id);
        } catch (error) {
            setErrors({ form: errorMessage(error) });
            return;
        }
        onDeleted(link);
    };

    return (
        <Dialog
            ref={dialog}
            title={site ? `Edit pixel ${link.slug}` : `Edit ${hostOf(shortOrigin)}/${link.slug}`}
            onClose={onClose}
            wide
        >
            <form className="editor" onSubmit={e => void save(e)}>
                {site ? (
                    <label className="field">
                        <span>Label</span>
                        <input
                            required
                            maxLength={200}
                            value={title}
                            onChange={e => setTitle(e.target.value)}
                        />
                        {errors.title && <small className="field-error">{errors.title}</small>}
                    </label>
                ) : (
                    <label className="field">
                        <span>Destination</span>
                        <input
                            type="url"
                            required
                            value={url}
                            onChange={e => {
                                const value = e.target.value;
                                setUrl(value);
                                setUtm(utmOf(value));
                            }}
                        />
                        {errors.url && <small className="field-error">{errors.url}</small>}
                    </label>
                )}
                <div className="field-row">
                    <label className="field">
                        <span>{site ? 'Pixel id' : 'Short link'}</span>
                        <span className="slug-input">
                            {!site && <span className="slug-host">{hostOf(shortOrigin)}/</span>}
                            <input value={slug} onChange={e => setSlug(e.target.value)} />
                        </span>
                        {site && (
                            <small className="muted">
                                Changing it changes the script tag and image; update your pages and
                                emails too.
                            </small>
                        )}
                        {errors.slug && <small className="field-error">{errors.slug}</small>}
                    </label>
                    {!site && (
                        <label className="field">
                            <span>Title</span>
                            <input
                                maxLength={200}
                                value={title}
                                placeholder="Optional"
                                onChange={e => setTitle(e.target.value)}
                            />
                        </label>
                    )}
                </div>
                <label className="field">
                    <span>Tags</span>
                    <input
                        value={tags}
                        placeholder="work, side-project"
                        onChange={e => setTags(e.target.value)}
                    />
                    {errors.tags && <small className="field-error">{errors.tags}</small>}
                </label>
                {!site && (
                    <fieldset className="utm" disabled={!parseUrl(url)}>
                        <legend>UTM parameters added to the destination</legend>
                        {UTM_FIELDS.map(key => (
                            <label className="field" key={key}>
                                <span>{key}</span>
                                <input
                                    value={utm[key] ?? ''}
                                    onChange={e => {
                                        const value = e.target.value;
                                        setUtm(current => ({ ...current, [key]: value }));
                                        setUrl(current => withUtm(current, key, value.trim()));
                                    }}
                                />
                            </label>
                        ))}
                    </fieldset>
                )}
                <div className="field-row">
                    <label className="field field-expires">
                        <span>Expires</span>
                        <input
                            type="datetime-local"
                            value={expires}
                            onChange={e => setExpires(e.target.value)}
                        />
                        {errors.expiresAt && (
                            <small className="field-error">{errors.expiresAt}</small>
                        )}
                    </label>
                    {!site && (
                        <label className="field field-redirect">
                            <span>Redirect type</span>
                            <select
                                value={redirectType}
                                onChange={e =>
                                    setRedirectType(Number(e.target.value) as RedirectType)
                                }
                            >
                                <option value={302}>302 temporary (every click counted)</option>
                                <option value={307}>307 temporary, keeps method</option>
                                <option value={301}>
                                    301 permanent (browsers cache it, undercounts)
                                </option>
                                <option value={308}>308 permanent, keeps method</option>
                            </select>
                        </label>
                    )}
                </div>
                {!site && (
                    <label className="checkbox track-device">
                        <input
                            type="checkbox"
                            checked={trackDevice}
                            onChange={e => setTrackDevice(e.target.checked)}
                        />
                        <span>
                            Detailed device tracking
                            <small>
                                Shows a brief redirect page that records battery, screen, GPU,
                                connection and more before forwarding. Adds a short delay; bots
                                still get a plain redirect.
                            </small>
                        </span>
                    </label>
                )}
                {!site && trackDevice && (
                    <label className="field track-mode">
                        <span>Tracking priority</span>
                        <select
                            value={trackMode}
                            onChange={e => setTrackMode(e.target.value as TrackMode)}
                        >
                            <option value="speed">
                                Speed: forward at once, record while the destination loads
                            </option>
                            <option value="complete">
                                Complete data: send the report before forwarding
                            </option>
                        </select>
                        <small className="muted">
                            A fast destination can cut Speed checks short. Complete data waits for
                            checks up to a timeout, but includes Bluetooth only if ready. Unfinished
                            checks mark the click partial.
                        </small>
                    </label>
                )}
                {!site && trackDevice && (
                    <label className="checkbox track-device">
                        <input
                            type="checkbox"
                            checked={blankPage}
                            onChange={e => setBlankPage(e.target.checked)}
                        />
                        <span>
                            Blank redirect page
                            <small>
                                Shows an empty page instead of “Redirecting to …”, so it looks like
                                the browser is still loading. With complete data, visitors may stare
                                at a blank page for up to 1.5 s. Not for downloads or app-store
                                links: the page stays up, blank, after the hand-off.
                            </small>
                        </span>
                    </label>
                )}
                {errors.conflict && (
                    <p className="error" role="alert">
                        This {site ? 'pixel' : 'link'} changed elsewhere. Your draft is still here.{' '}
                        <a href={site ? '/pixels' : '/links'} target="_blank" rel="noreferrer">
                            Open the latest list in a new tab
                        </a>{' '}
                        to compare and reapply your edits.
                    </p>
                )}
                {errors.form && (
                    <p className="error" role="alert">
                        {errors.form}
                    </p>
                )}
                <div className="button-row spread">
                    {confirmDelete ? (
                        <span className="button-row">
                            {site
                                ? 'Delete this pixel and all its views?'
                                : 'Delete this link and all its clicks?'}
                            <button
                                type="button"
                                className="button danger"
                                disabled={saving}
                                onClick={() => void remove()}
                            >
                                Delete
                            </button>
                            <button
                                type="button"
                                className="button"
                                autoFocus
                                onClick={() => setConfirmDelete(false)}
                            >
                                Keep
                            </button>
                        </span>
                    ) : (
                        <button
                            type="button"
                            className="text-button danger"
                            autoFocus={confirmDelete === false}
                            disabled={saving}
                            onClick={() => setConfirmDelete(true)}
                        >
                            {site ? 'Delete pixel' : 'Delete link'}
                        </button>
                    )}
                    <span className="button-row">
                        <DialogClose className="button">Cancel</DialogClose>
                        <BusyButton type="submit" className="button primary" disabled={saving}>
                            {saving ? 'Saving…' : 'Save changes'}
                        </BusyButton>
                    </span>
                </div>
            </form>
        </Dialog>
    );
}
