import { type FormEvent, useState } from 'react';

import type { Link, LinkKind } from '../../../shared/types.ts';
import { api, ApiRequestError, errorMessage } from '../api.ts';
import { hostOf } from '../format.ts';
import { BusyButton } from './BusyButton.tsx';
import { useToast } from './Toast.tsx';

interface CreateBarProps {
    /** A short link, or a site to track with a script tag. */
    kind?: LinkKind;
    shortOrigin: string;
    initialUrl?: string;
    onCreated: (link: Link) => void;
}

export function CreateBar({
    kind = 'link',
    shortOrigin,
    initialUrl = '',
    onCreated
}: CreateBarProps) {
    const site = kind === 'pixel';
    const toast = useToast();
    const [url, setUrl] = useState(initialUrl);
    const [slug, setSlug] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        try {
            // A pixel's box is its label; a short link's is its destination.
            const link = await api.createLink(
                site
                    ? { kind, title: url.trim(), slug: slug.trim() }
                    : { kind, url: url.trim(), slug: slug.trim() }
            );
            if (site) {
                // Its page has the script tag to install.
                toast.show(`Added ${link.title ?? link.slug}`);
            } else {
                const short = `${shortOrigin}/${link.slug}`;
                try {
                    await navigator.clipboard.writeText(short);
                    toast.show(`Copied ${hostOf(short)}`);
                } catch {
                    toast.show(`Created ${hostOf(short)}`);
                }
            }
            setUrl('');
            setSlug('');
            onCreated(link);
        } catch (error_) {
            setError(
                error_ instanceof ApiRequestError
                    ? (error_.issues?.[0]?.message ?? error_.message)
                    : errorMessage(error_)
            );
        } finally {
            setBusy(false);
        }
    };

    return (
        <form className="create-bar" onSubmit={e => void submit(e)}>
            <label className="create-url">
                <span className="visually-hidden">{site ? 'Label' : 'Long URL'}</span>
                <input
                    type={site ? 'text' : 'url'}
                    required
                    maxLength={site ? 200 : undefined}
                    autoFocus
                    placeholder={site ? 'Label, e.g. Blog or Newsletter' : 'Paste a long link'}
                    value={url}
                    onChange={e => setUrl(e.target.value)}
                />
            </label>
            <label className="create-slug slug-input">
                {!site && <span className="slug-host">{hostOf(shortOrigin)}/</span>}
                <span className="visually-hidden">
                    {site ? 'Pixel id (optional)' : 'Custom slug (optional)'}
                </span>
                <input
                    placeholder={site ? 'Custom id (optional)' : 'random'}
                    title={
                        site
                            ? 'The id in the pixel’s script tag and image. Leave empty for a random one.'
                            : 'Leave empty for a random slug, or type / to make this the root link'
                    }
                    value={slug}
                    onChange={e => setSlug(e.target.value)}
                />
            </label>
            <BusyButton type="submit" className="button primary" disabled={busy}>
                {site ? 'Add pixel' : 'Shorten'}
            </BusyButton>
            {error && (
                <p className="error create-error" role="alert">
                    {error}
                </p>
            )}
        </form>
    );
}
