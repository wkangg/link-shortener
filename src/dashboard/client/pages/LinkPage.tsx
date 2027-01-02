import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { linkPath } from '../../../shared/linkPath.ts';
import type { LinkKind } from '../../../shared/types.ts';
import { api, ApiRequestError, errorMessage } from '../api.ts';
import { Analytics } from '../components/Analytics.tsx';
import { BusyButton } from '../components/BusyButton.tsx';
import { LinkActions } from '../components/LinkActions.tsx';
import { LinkWebhooks } from '../components/LinkWebhooks.tsx';
import { useToast } from '../components/Toast.tsx';
import { useConfig } from '../config.tsx';
import { formatDateTime, hostOf, pageTitle } from '../format.ts';
import { isCurrentLocation, linkClick, navigate } from '../router.ts';
import { useApi } from '../useApi.ts';

export function LinkPage({
    entry,
    path,
    kind,
    slug
}: {
    entry: number;
    path: string;
    kind: LinkKind;
    slug: string;
}) {
    const { shortOrigin } = useConfig();
    const toast = useToast();
    const [version, setVersion] = useState(0);
    const [archiving, setArchiving] = useState(false);
    const [webhooksOpen, setWebhooksOpen] = useState(false);
    const webhooksButton = useRef<HTMLButtonElement>(null);
    // The archived state the last toggle started from, so only the label that replaces it
    // animates in: not the old one while the refresh is in flight, and not on load.
    const [toggledFrom, setToggledFrom] = useState<boolean | null>(null);
    const {
        data: link,
        error,
        loading
    } = useApi(`${path}|${version}`, signal => api.linkBySlug(kind, slug, signal));
    const linkId = link?.id ?? null;
    const activeLinkId = useRef<number | null>(null);
    useLayoutEffect(() => {
        activeLinkId.current = linkId;
        return () => {
            activeLinkId.current = null;
        };
    }, [linkId]);
    const loadedSlug = link?.slug;
    // Only a 404 means the link is gone; a network or server error says nothing about it.
    const missing = error instanceof ApiRequestError && error.status === 404;

    // Replaces App's "Link · …" placeholder once the slug is known ("nl-oct · s.example"),
    // or says why there's no link, like unknown paths do.
    useEffect(() => {
        if (loadedSlug !== undefined) document.title = pageTitle(loadedSlug || '/', shortOrigin);
        else if (error) document.title = pageTitle(missing ? 'Not found' : 'Error', shortOrigin);
    }, [loadedSlug, error, missing, shortOrigin]);

    if (error) {
        return (
            <main className="page">
                <p className="error">
                    {missing
                        ? 'This doesn’t exist any more.'
                        : `Couldn’t load this: ${error.message}`}{' '}
                    {!missing && (
                        <button
                            type="button"
                            className="button"
                            onClick={() => setVersion(v => v + 1)}
                        >
                            Retry
                        </button>
                    )}
                </p>
                <a href="/" onClick={linkClick}>
                    Back to the overview
                </a>
            </main>
        );
    }
    if (!link) return <main className="page" aria-busy="true" />;
    const site = link.kind === 'pixel';

    const toggleArchived = async () => {
        setArchiving(true);
        try {
            await api.updateLink(link, { archived: !link.archived });
        } catch (error) {
            toast.show(errorMessage(error));
            if (error instanceof ApiRequestError && error.status === 412) setVersion(v => v + 1);
            return;
        } finally {
            setArchiving(false);
        }
        toast.show(
            link.archived
                ? 'Restored'
                : site
                  ? 'Archived: page views are no longer recorded'
                  : 'Archived: the short link now returns 404'
        );
        setToggledFrom(link.archived);
        setVersion(v => v + 1);
    };

    return (
        <main className="page">
            <header className="link-header">
                <div>
                    <h1 className="slug slug-large">
                        {!site && <span className="slug-host">{hostOf(shortOrigin)}/</span>}
                        {link.slug}
                    </h1>
                    <p className="destination">
                        {link.title && <strong>{link.title} </strong>}
                        {link.url && (
                            <a href={link.url} target="_blank" rel="noreferrer">
                                {link.url}
                            </a>
                        )}
                    </p>
                    <p className="link-meta">
                        <span>Created {formatDateTime(link.createdAt)}</span>
                        {link.expiresAt !== null && (
                            <span>Expires {formatDateTime(link.expiresAt)}</span>
                        )}
                        {/* Always there, so it can grow in and shrink away. */}
                        <span
                            className={
                                link.archived ? 'warn archived-flag' : 'warn archived-flag off'
                            }
                            aria-hidden={!link.archived}
                        >
                            Archived
                        </span>
                        {link.tags.map(t => (
                            <span key={t} className="tag">
                                {t}
                            </span>
                        ))}
                    </p>
                </div>
                <div className="link-header-actions">
                    <LinkActions
                        key={link.id}
                        link={link}
                        editDisabled={loading}
                        onChanged={saved => {
                            if (
                                activeLinkId.current !== saved.id ||
                                !isCurrentLocation(path, entry)
                            ) {
                                return;
                            }
                            const nextPath = linkPath(saved);
                            if (saved.slug !== link.slug && nextPath !== path) {
                                navigate(nextPath, true);
                            } else {
                                setVersion(v => v + 1);
                            }
                        }}
                        onDeleted={deleted => {
                            if (
                                activeLinkId.current === deleted.id &&
                                isCurrentLocation(path, entry)
                            ) {
                                navigate(site ? '/pixels' : '/links');
                            }
                        }}
                    />
                    <button
                        ref={webhooksButton}
                        type="button"
                        className="text-button"
                        onClick={() => setWebhooksOpen(true)}
                    >
                        Webhooks
                    </button>
                    <BusyButton
                        disabled={archiving || loading}
                        className="text-button"
                        onClick={() => void toggleArchived()}
                    >
                        <span
                            key={String(link.archived)}
                            className={
                                toggledFrom !== null && link.archived !== toggledFrom
                                    ? 'swap-in'
                                    : undefined
                            }
                        >
                            {link.archived ? 'Restore' : 'Archive'}
                        </span>
                    </BusyButton>
                </div>
            </header>
            <Analytics key={link.id} linkId={link.id} pages={site} />
            {webhooksOpen && (
                <LinkWebhooks
                    // Unlike Analytics' key, which is its sibling.
                    key={`webhooks-${link.id}`}
                    link={link}
                    onClose={() => {
                        setWebhooksOpen(false);
                        // After adding one, which replaced the dialog this button opened.
                        if (document.activeElement === document.body)
                            webhooksButton.current?.focus();
                    }}
                />
            )}
        </main>
    );
}
