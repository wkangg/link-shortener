import { useState } from 'react';

import type { Link } from '../../../shared/types.ts';
import { api, ApiRequestError, errorMessage } from '../api.ts';
import { emailPixelSnippet, noscriptSnippet, scriptSnippet } from '../siteSnippet.ts';
import { Dialog } from './Dialog.tsx';
import { useCopy, useToast } from './Toast.tsx';

interface SiteSnippetProps {
    site: Link;
    shortOrigin: string;
    onChanged: (site: Link) => void;
    onClose: () => void;
}

export function SiteSnippet({ site, shortOrigin, onChanged, onClose }: SiteSnippetProps) {
    const copy = useCopy();
    const toast = useToast();
    const [saving, setSaving] = useState(false);
    const { emailImage } = site;
    const script = scriptSnippet(shortOrigin, site.slug);
    const pixel = emailPixelSnippet(shortOrigin, site.slug);
    const noscript = noscriptSnippet(shortOrigin, site.slug);

    const togglePixel = async (on: boolean) => {
        if (saving) return;
        setSaving(true);
        try {
            const updated = await api.updateLink(site, { emailImage: on });
            toast.show(on ? 'Image on' : 'Image off: it no longer records views');
            onChanged(updated);
        } catch (error) {
            if (error instanceof ApiRequestError && error.status === 412) {
                try {
                    onChanged(await api.link(site.id));
                    toast.show('Pixel changed elsewhere. Check the current setting and try again.');
                } catch (refreshError) {
                    toast.show(`Couldn’t refresh pixel: ${errorMessage(refreshError)}`);
                }
            } else {
                toast.show(`Couldn’t save: ${errorMessage(error)}`);
            }
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog title={`Install pixel ${site.slug}`} onClose={onClose} wide>
            <section className="site-snippet">
                <h3>Website</h3>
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
                <details className="snippet-more">
                    <summary>Also count visitors without JavaScript</summary>
                    <p className="muted">
                        A fallback image in a &lt;noscript&gt; tag. Rarely needed: few people browse
                        with JavaScript off, and their views have no page, referrer or device
                        report.
                    </p>
                    <p>
                        Paste this right after <code>&lt;body&gt;</code> on the same pages (an image
                        isn’t allowed in <code>&lt;head&gt;</code>).
                    </p>
                    {!emailImage && (
                        <p className="warn">
                            It uses the pixel’s image, which records only while “Record views with
                            an image” below is on.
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
                </details>
            </section>
            <section className="site-snippet">
                <h3>Emails</h3>
                <label className="checkbox track-device">
                    <input
                        type="checkbox"
                        checked={emailImage}
                        // Not `disabled`, which would take the keyboard focus off it.
                        aria-disabled={saving || undefined}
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
            </section>
        </Dialog>
    );
}
