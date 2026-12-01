import { useState } from 'react';

import type { Link } from '../../../shared/types.ts';
import { useConfig } from '../config.tsx';
import { hostOf } from '../format.ts';
import { scriptSnippet } from '../siteSnippet.ts';
import { LinkEditor } from './LinkEditor.tsx';
import { QrDialog } from './QrDialog.tsx';
import { useToast } from './Toast.tsx';

interface LinkActionsProps {
    link: Link;
    onChanged: (link: Link) => void;
    onDeleted: (link: Link) => void;
    /** Shows an Install button before Copy (a pixel's page, not the list rows). */
    onInstall?: () => void;
}

/** Copies text to the clipboard and confirms with a toast. */
export function useCopy() {
    const toast = useToast();
    return async (text: string, message: string) => {
        try {
            await navigator.clipboard.writeText(text);
            toast.show(message);
        } catch {
            toast.show('Clipboard is not available here');
        }
    };
}

/** Copy, QR and Edit for one link (a site's Copy is its script tag, and it has no QR). */
export function LinkActions({ link, onChanged, onDeleted, onInstall }: LinkActionsProps) {
    const { shortOrigin } = useConfig();
    const toast = useToast();
    const copy = useCopy();
    const [open, setOpen] = useState<'qr' | 'edit' | null>(null);
    const shortUrl = `${shortOrigin}/${link.slug}`;

    return (
        <div className="link-actions">
            {onInstall && (
                <button type="button" className="button small" onClick={onInstall}>
                    Install
                </button>
            )}
            {link.kind === 'pixel' ? (
                <button
                    type="button"
                    className="button small"
                    title="Copy the pixel’s script tag"
                    onClick={() =>
                        void copy(scriptSnippet(shortOrigin, link.slug), 'Copied the script tag')
                    }
                >
                    Copy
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
