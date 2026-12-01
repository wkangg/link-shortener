import { useState } from 'react';

import type { Link } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { emailPixelSnippet, noscriptSnippet, scriptSnippet } from '../siteSnippet.ts';
import { useCopy } from './LinkActions.tsx';
import { useToast } from './Toast.tsx';

interface SiteSnippetProps {
    site: Link;
    shortOrigin: string;
    /** After the email pixel is turned on or off. */
    onChanged: () => void;
}

/** How to add a site's tracking to its pages, and to emails. */
export function SiteSnippet({ site, shortOrigin, onChanged }: SiteSnippetProps) {
    const copy = useCopy();
    const toast = useToast();
    const [saving, setSaving] = useState(false);
    // Only changes what's shown here; the fallback is the image, so it records while that's on.
    const [withNoscript, setWithNoscript] = useState(false);
    // The value just saved, shown until the page's refetch brings it back in `site`, so a
    // quick second click toggles from what's saved rather than from the stale prop.
    const [saved, setSaved] = useState<boolean | null>(null);
    if (saved !== null && saved === site.emailImage) setSaved(null);
    const emailImage = saved ?? site.emailImage;
    const script = scriptSnippet(shortOrigin, site.slug);
    const pixel = emailPixelSnippet(shortOrigin, site.slug);
    const noscript = noscriptSnippet(shortOrigin, site.slug);

    const togglePixel = async (on: boolean) => {
        setSaving(true);
        try {
            const updated = await api.updateLink(site.id, { emailImage: on });
            setSaved(updated.emailImage);
            toast.show(on ? 'Image on' : 'Image off: it no longer records views');
            onChanged();
        } catch (error) {
            toast.show(`Couldn’t save: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="site-snippets">
            {/* Both collapsed so the stats below are in view; they're only needed when setting up. */}
            <details className="site-snippet site-collapsible">
                <summary>
                    <h2>Install</h2>
                </summary>
                <p>
                    Paste this into every page you want to track, before <code>&lt;/head&gt;</code>.
                    Each page view is recorded with the same details as a click on a tracked short
                    link: location, network, device, browser, referrer, UTM tags and the device
                    report.
                </p>
                <pre className="code">{script}</pre>
                <button
                    type="button"
                    className="button small"
                    onClick={() => void copy(script, 'Copied the script tag')}
                >
                    Copy script tag
                </button>
                <label className="checkbox track-device">
                    <input
                        type="checkbox"
                        checked={withNoscript}
                        onChange={e => setWithNoscript(e.target.checked)}
                    />
                    <span>
                        Also count visitors without JavaScript
                        <small>
                            A fallback image in a &lt;noscript&gt; tag. Rarely needed: few people
                            browse with JavaScript off, and their views have no page, referrer or
                            device report.
                        </small>
                    </span>
                </label>
                {withNoscript && (
                    <>
                        <p>
                            Paste this right after <code>&lt;body&gt;</code> on the same pages (an
                            image isn’t allowed in <code>&lt;head&gt;</code>).
                        </p>
                        {!emailImage && (
                            <p className="warn">
                                It uses the pixel’s image, which records only while “Record views
                                with an image” below is on.
                            </p>
                        )}
                        <pre className="code">{noscript}</pre>
                        <button
                            type="button"
                            className="button small"
                            onClick={() => void copy(noscript, 'Copied the noscript tag')}
                        >
                            Copy noscript tag
                        </button>
                    </>
                )}
            </details>
            <details className="site-snippet site-collapsible">
                <summary>
                    <h2>Emails</h2>
                </summary>
                <label className="checkbox track-device">
                    <input
                        type="checkbox"
                        checked={emailImage}
                        disabled={saving}
                        onChange={e => void togglePixel(e.target.checked)}
                    />
                    <span>
                        Record views with an image (emails and no-JavaScript)
                        <small>
                            Off by default: anyone with the image’s address can add views by loading
                            it.
                        </small>
                    </span>
                </label>
                {emailImage && (
                    <>
                        <p>
                            Emails can’t run scripts, so add this image to the email’s HTML instead.
                            Each open is recorded as a view from the image request alone: no
                            referrer, page or device report.
                        </p>
                        <p className="muted">
                            Some mail apps load images through their own servers (Gmail) or ahead of
                            time (Apple Mail Privacy Protection). Those opens show the mail
                            provider’s location and network rather than the reader’s, and Apple’s
                            may count emails nobody opened. Opens are missed when images are
                            blocked.
                        </p>
                        <pre className="code">{pixel}</pre>
                        <button
                            type="button"
                            className="button small"
                            onClick={() => void copy(pixel, 'Copied the image tag')}
                        >
                            Copy image tag
                        </button>
                    </>
                )}
            </details>
        </div>
    );
}
