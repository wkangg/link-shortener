import { useState } from 'react';

import type { Link } from '../../../shared/types.ts';
import { useConfig } from '../config.tsx';
import { hostOf } from '../format.ts';
import { LinkEditor } from './LinkEditor.tsx';
import { QrDialog } from './QrDialog.tsx';
import { SiteSnippet } from './SiteSnippet.tsx';
import { useCopy, useToast } from './Toast.tsx';

interface LinkActionsProps {
    link: Link;
    onChanged: (link: Link) => void;
    onDeleted: (link: Link) => void;
}

/** Copy, QR and Edit for one link; a site has Install (its snippets) in place of Copy and QR. */
export function LinkActions({ link, onChanged, onDeleted }: LinkActionsProps) {
    const { shortOrigin } = useConfig();
    const toast = useToast();
    const copy = useCopy();
    const [open, setOpen] = useState<'qr' | 'edit' | 'install' | null>(null);
    const shortUrl = `${shortOrigin}/${link.slug}`;

    return (
        <div className="link-actions">
            {link.kind === 'pixel' ? (
                <button type="button" className="button small" onClick={() => setOpen('install')}>
                    Install
                </button>
            ) : (
                <>
                    <button
                        type="button"
                        className="button small"
                        onClick={() => void copy(shortUrl, `Copied ${hostOf(shortUrl)}`)}
                    >
                        Copy
                    </button>
                    <button type="button" className="button small" onClick={() => setOpen('qr')}>
                        QR
                    </button>
                </>
            )}
            <button type="button" className="button small" onClick={() => setOpen('edit')}>
                Edit
            </button>
            {open === 'qr' && (
                <QrDialog shortUrl={shortUrl} slug={link.slug} onClose={() => setOpen(null)} />
            )}
            {open === 'install' && (
                <SiteSnippet
                    site={link}
                    shortOrigin={shortOrigin}
                    onChanged={onChanged}
                    onClose={() => setOpen(null)}
                />
            )}
            {open === 'edit' && (
                <LinkEditor
                    link={link}
                    shortOrigin={shortOrigin}
                    onClose={() => setOpen(null)}
                    // The editor closes itself after a save, animating out.
                    onSaved={saved => {
                        toast.show('Changes saved');
                        onChanged(saved);
                    }}
                    onDeleted={deleted => {
                        setOpen(null);
                        toast.show(`Deleted /${deleted.slug}`);
                        onDeleted(deleted);
                    }}
                />
            )}
        </div>
    );
}
